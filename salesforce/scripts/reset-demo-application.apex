// Resets the demo loan application (PAN ABCPV1234K) so the document collection flow can be run again:
// clears the Aadhaar/RC statuses and RC fields, and deletes the files filed against it.
//   sf apex run -o hfc-web -f scripts/reset-demo-application.apex
String pan = 'ABCPV1234K';
Opportunity o = [SELECT Id FROM Opportunity WHERE PAN_Number__c = :pan ORDER BY CreatedDate DESC LIMIT 1];
o.Aadhaar_Status__c = 'Pending';
o.RC_Status__c = 'Pending';
o.Document_Checklist_Status__c = 'Pending';
o.RC_Owner_Name__c = null;
o.RC_Registration_Number__c = null;
o.RC_Vehicle_Make__c = null;
o.RC_Vehicle_Model__c = null;
o.RC_Chassis_Number__c = null;
o.RC_Engine_Number__c = null;
o.RC_Manufacture_Year__c = null;
o.RC_Manufacture_Month__c = null;
o.RC_Extraction_Notes__c = null;
o.RC_Extracted_On__c = null;
update o;
List<Id> docs = new List<Id>();
for (ContentDocumentLink l : [SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId = :o.Id]) {
    docs.add(l.ContentDocumentId);
}
delete [SELECT Id FROM ContentDocument WHERE Id IN :docs];
System.debug('Reset ' + o.Id + ' and removed ' + docs.size() + ' file(s)');
